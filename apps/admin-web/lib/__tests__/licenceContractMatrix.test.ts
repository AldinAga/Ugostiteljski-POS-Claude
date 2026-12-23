import { describe, expect, it } from 'vitest';
import {
  bannerFor,
  BLOCKED_TEXT,
  licenceErrorMessage,
  lockNotice,
  NO_LICENCE_TEXT,
  periodEndLabel,
  stateExplanation,
  stateLabel,
} from '../licence';
import { renewalMessage } from '../licenceScreen';
import { lockLevelForCode, lockLevelForStatus, type LockLevel } from '../licenceLock';
import type { LicenceStatus } from '@/types/licence';

// docs/licence-402-contract-for-clients.md: only a genuine expiry may leave reading open (and even
// then the server opens just the till/kitchen/catalog read routes). Suspended, revoked, cancelled,
// unknown and "none" lock everything. A cancelled subscription from Central Admin arrives as parent
// 'none' (state NONE, no reason, 402 no_entitlement), so NONE must not claim "not activated" or
// "cancelled"; only reason 'cancelled' may say the subscription was cancelled.

const NOW = new Date('2026-12-22T10:00:00Z');
const status = (state: string, reason?: string | null): LicenceStatus =>
  ({
    state,
    reason,
    currentPeriodEnd: null,
    graceUntil: null,
    modules: [],
    limits: {},
    usage: { locations: 0, devices: 0, users: 0 },
  }) as LicenceStatus;

// What each fully locked case must say (and the others must not).
const SUSPENDED = 'Licenca je suspendovana. Rad je blokiran. Obratite se podršci.';
const REVOKED = 'Licenca je opozvana. Rad je blokiran. Obratite se podršci.';
const CANCELLED = 'Pretplata je otkazana. Za ponovno aktiviranje se obratite podršci.';

type Row = {
  state: string;
  reason?: string;
  lock: LockLevel;
  /** Exact banner / explanation text for locked rows. */
  text?: string;
};
const STATUS_MATRIX: Row[] = [
  { state: 'VALID', lock: 'none' },
  { state: 'GRACE', lock: 'none' },
  { state: 'EXPIRED', reason: 'expired', lock: 'writes' },
  { state: 'EXPIRED', reason: 'suspended', lock: 'full', text: SUSPENDED },
  { state: 'EXPIRED', reason: 'revoked', lock: 'full', text: REVOKED },
  { state: 'EXPIRED', reason: 'cancelled', lock: 'full', text: CANCELLED },
  { state: 'EXPIRED', reason: 'unknown', lock: 'full', text: BLOCKED_TEXT },
  { state: 'EXPIRED', reason: undefined, lock: 'full', text: BLOCKED_TEXT },
  { state: 'NONE', lock: 'full', text: NO_LICENCE_TEXT },
];

describe('GET /licence/status: state x reason -> lock level and wording', () => {
  it.each(STATUS_MATRIX)('$state / $reason', ({ state, reason, lock, text }) => {
    const s = status(state, reason);
    expect(lockLevelForStatus(s)).toBe(lock);
    const banner = bannerFor(s, NOW)?.text ?? '';
    const lockedTexts = [stateExplanation(s.state, reason), banner, lockNotice(s).text];

    if (text) {
      // Locked: banner and shell notice say exactly this; the card explanation too (except NONE,
      // whose card line is shorter and the call to action comes from renewalMessage).
      expect(banner).toBe(text);
      expect(lockNotice(s).text).toBe(text);
      if (state === 'EXPIRED') expect(stateExplanation(s.state, reason)).toBe(text);
      for (const t of [...lockedTexts, stateLabel(s.state, reason)]) {
        // Never promise a view or a till action the server may refuse.
        expect(t).not.toMatch(/pregled radi|naplat|kasa|kasi/i);
        // A block is not an expiry, and NONE is not "not activated" nor "cancelled".
        expect(t).not.toMatch(/istekla/);
        if (state === 'NONE') expect(t).not.toMatch(/nije aktivirana|otkazana|suspendovana/);
      }
    } else if (state === 'EXPIRED') {
      expect(banner).toMatch(/istekla/);
      for (const t of [banner, stateLabel(s.state, reason)]) expect(t).not.toMatch(/blokir|otkaz/);
    }
    // An expired date is not "važi do".
    expect(periodEndLabel('EXPIRED')).not.toMatch(/važi/);
  });

  it('cancelled never reads as not-activated or expired, in any text', () => {
    const s = status('EXPIRED', 'cancelled');
    const all = [
      stateLabel(s.state, 'cancelled'),
      stateExplanation(s.state, 'cancelled'),
      bannerFor(s, NOW)?.text,
      renewalMessage(s, NOW) ?? '',
    ].join(' | ');
    expect(all).toMatch(/Pretplata je otkazana/);
    expect(all).not.toMatch(/nije aktivirana|istekla/);
  });

  it('NONE renewal message does not claim "nije aktivirana"', () => {
    expect(renewalMessage(status('NONE'), NOW)).toBe(
      'Za aktivaciju ili ponovno aktiviranje se obratite podršci.'
    );
  });

  it('no status (block known only from a 402) gets the generic block text', () => {
    expect(lockNotice(undefined).text).toBe(BLOCKED_TEXT);
  });
});

describe('402 body: code (+ reason) -> lock level and Serbian text', () => {
  const CODES: [unknown, unknown, LockLevel, string | RegExp][] = [
    ['subscription_expired', 'expired', 'writes', /^Licenca je istekla\./],
    ['licence_blocked', 'suspended', 'full', SUSPENDED],
    ['licence_blocked', 'revoked', 'full', REVOKED],
    ['licence_blocked', 'cancelled', 'full', CANCELLED],
    ['licence_blocked', 'unknown', 'full', BLOCKED_TEXT],
    ['licence_blocked', undefined, 'full', BLOCKED_TEXT],
    ['licence_blocked', 'constructor', 'full', BLOCKED_TEXT],
    ['no_entitlement', undefined, 'full', NO_LICENCE_TEXT],
    ['some_future_code', 'cancelled', 'full', BLOCKED_TEXT],
    [undefined, undefined, 'full', BLOCKED_TEXT],
  ];
  it.each(CODES)('%s / %s', (code, reason, lock, expected) => {
    expect(lockLevelForCode(code)).toBe(lock);
    const msg = licenceErrorMessage(402, code, reason) ?? '';
    if (typeof expected === 'string') expect(msg).toBe(expected);
    else expect(msg).toMatch(expected);
    // subscription_expired is never sent for a suspension, so its text must not mention one.
    if (code === 'subscription_expired') expect(msg).not.toMatch(/suspendovana/);
  });
  it('non-402 is left to the server text', () => {
    expect(licenceErrorMessage(500, 'subscription_expired')).toBeUndefined();
  });
});
