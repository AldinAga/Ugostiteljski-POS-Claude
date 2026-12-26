/**
 * Which local KDS calls the licence lets through (plan section 7, #321 section 6).
 *
 * The hard lock (components/hard-lock.ts) lets every GET through except under a blocked licence
 * and answers non-GET routes it does not know with 423, so it cannot be the gate for the kitchen
 * (a plain expiry, a missing entitlement): this one runs first in every local KDS route, GET
 * included.
 *
 *  - A real expiry keeps the kitchen working: the board can be read and an item that already
 *    exists can still be finished. Anything that would be NEW is 402 `subscription_expired`.
 *  - A missing entitlement is 402 `no_entitlement`.
 *  - Suspended, revoked, cancelled, clock tamper and any state this code does not know lock reading
 *    too (423). An unknown state locks: unlocking is an allow-list.
 */

import type { HardLockState } from '../hard-lock.js';
import { plainExpiryField } from '../lock-body.js';

export type KdsLicenceOperation = { kind: 'read' } | { kind: 'bump'; itemExists: boolean };

export interface KdsLicenceRefusal {
  status: 402 | 423;
  body: {
    statusCode: 402 | 423;
    code: string;
    message: string;
    reasonCode?: string;
    /** On a 423 under ENTITLEMENT_EXPIRED only: false for a cancelled subscription (lock-body.ts). */
    plainExpiry?: boolean;
  };
}

export type KdsLicenceVerdict =
  { allow: true; licenceLock: 'expired' | null } | ({ allow: false } & KdsLicenceRefusal);

const EXPIRED_MESSAGE = 'Pretplata je istekla. Nove stavke se ne primaju dok se ne obnovi.';
const NO_ENTITLEMENT_MESSAGE = 'Licenca nije aktivirana. Obratite se vlasniku lokala.';
const LOCKED_MESSAGE = 'Kuhinjski ekran je zaključan licencom. Obratite se vlasniku lokala.';

export function judgeKdsLicence(
  state: Pick<HardLockState, 'isLocked' | 'reasonCode' | 'plainExpiry'>,
  op: KdsLicenceOperation
): KdsLicenceVerdict {
  if (!state.isLocked) return { allow: true, licenceLock: null };

  switch (state.reasonCode) {
    case 'ENTITLEMENT_EXPIRED':
      // A cancelled subscription carries the same code; only a plain term expiry keeps the kitchen
      // open, so anything the hard lock did not mark as one is locked (fail closed).
      if (state.plainExpiry !== true) return locked(state);
      if (op.kind === 'bump' && !op.itemExists) {
        return {
          allow: false,
          status: 402,
          body: { statusCode: 402, code: 'subscription_expired', message: EXPIRED_MESSAGE },
        };
      }
      return { allow: true, licenceLock: 'expired' };
    case 'ENTITLEMENT_MISSING':
    case 'ENTITLEMENT_MISSING_OFFLINE':
      return {
        allow: false,
        status: 402,
        body: { statusCode: 402, code: 'no_entitlement', message: NO_ENTITLEMENT_MESSAGE },
      };
    default:
      return locked(state);
  }
}

function locked(state: Pick<HardLockState, 'reasonCode' | 'plainExpiry'>): KdsLicenceVerdict {
  return {
    allow: false,
    status: 423,
    body: {
      statusCode: 423,
      code: 'KDS_LICENCE_LOCKED',
      message: LOCKED_MESSAGE,
      ...(state.reasonCode ? { reasonCode: state.reasonCode } : {}),
      ...plainExpiryField(state),
    },
  };
}
