/**
 * Why a licence is EXPIRED to the UIs. Only 'expired' is a genuine end of the paid period; every
 * other value is a lock the restaurant did not run out of: the parent suspended, revoked or
 * cancelled it, or we cannot tell ('unknown': a status we do not recognise, or an active row with
 * no grace_until to bound it). The error filter forwards `reason` only when it is one of these.
 */
export const LICENCE_REASONS = ['expired', 'suspended', 'revoked', 'cancelled', 'unknown'] as const;

export type LicenceReason = (typeof LICENCE_REASONS)[number];

export function isLicenceReason(value: unknown): value is LicenceReason {
  return typeof value === 'string' && (LICENCE_REASONS as readonly string[]).includes(value);
}
