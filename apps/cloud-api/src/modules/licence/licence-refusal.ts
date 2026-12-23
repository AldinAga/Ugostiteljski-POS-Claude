import { HttpException, HttpStatus } from '@nestjs/common';
import type { RequestLicence } from './licence-state.service';

/**
 * What a QR guest gets while the licence is blocked or missing: a 402 with no `reason`, so a
 * diner learns nothing about the restaurant's account (suspended vs cancelled). A genuine expiry
 * is not refused for guests: they still read the menu.
 */
export function guestLicenceRefusal(): HttpException {
  return new HttpException(
    {
      statusCode: HttpStatus.PAYMENT_REQUIRED,
      message: 'Usluga trenutno nije dostupna.',
      code: 'licence_blocked',
    },
    HttpStatus.PAYMENT_REQUIRED
  );
}

/** True when a guest must be refused: no licence, or a block (anything but a genuine expiry). */
export function guestLockedOut(licence: Pick<RequestLicence, 'state' | 'lapsedReadable'>): boolean {
  if (licence.state === 'NONE') return true;
  return licence.state === 'EXPIRED' && licence.lapsedReadable !== true;
}

/**
 * The one place that builds the 402 body for a locked licence, so the guard, the order routes and
 * the order service can never answer differently (clients key on `code` and `reason`):
 *  - NONE                        -> no_entitlement
 *  - genuine expiry              -> subscription_expired / reason 'expired'
 *  - suspended/revoked/cancelled -> licence_blocked / that reason (an EXPIRED licence without a
 *    reason is treated as a block, fail closed)
 */
export function licenceRefusal(licence: Pick<RequestLicence, 'state' | 'reason'>): HttpException {
  if (licence.state === 'NONE') {
    return new HttpException(
      {
        statusCode: HttpStatus.PAYMENT_REQUIRED,
        message: 'Nema aktivne licence. Pretplata je obavezna.',
        code: 'no_entitlement',
      },
      HttpStatus.PAYMENT_REQUIRED
    );
  }
  const blocked = licence.reason !== 'expired';
  return new HttpException(
    {
      statusCode: HttpStatus.PAYMENT_REQUIRED,
      message: blocked ? 'Licenca je blokirana.' : 'Licenca je istekla.',
      code: blocked ? 'licence_blocked' : 'subscription_expired',
      reason: licence.reason ?? 'unknown',
    },
    HttpStatus.PAYMENT_REQUIRED
  );
}
