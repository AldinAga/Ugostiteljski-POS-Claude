import { describe, expect, it } from 'vitest';
import {
  bannerFor,
  BLOCKED_TEXT,
  licenceErrorMessage,
  periodEndLabel,
  stateExplanation,
  stateLabel,
} from '../licence';
import { lockLevelForCode, lockLevelForStatus, type LockLevel } from '../licenceLock';
import type { LicenceStatus } from '@/types/licence';

// docs/licence-402-contract-for-clients.md: only a genuine expiry may leave reading open (and even
// then the server opens just the till/kitchen/catalog read routes). Suspended, revoked, cancelled,
// unknown and "none" lock everything. No text may promise a view that works, or an action the
// server refuses, and a block must never be worded as an expiry.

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

type Row = { state: string; reason?: string; lock: LockLevel; blocked: boolean };
const STATUS_MATRIX: Row[] = [
  { state: 'VALID', lock: 'none', blocked: false },
  { state: 'GRACE', lock: 'none', blocked: false },
  { state: 'EXPIRED', reason: 'expired', lock: 'writes', blocked: false },
  { state: 'EXPIRED', reason: 'suspended', lock: 'full', blocked: true },
  { state: 'EXPIRED', reason: 'revoked', lock: 'full', blocked: true },
  { state: 'EXPIRED', reason: 'cancelled', lock: 'full', blocked: true },
  { state: 'EXPIRED', reason: 'unknown', lock: 'full', blocked: true },
  { state: 'EXPIRED', reason: undefined, lock: 'full', blocked: true },
  { state: 'NONE', lock: 'full', blocked: false },
];

describe('GET /licence/status: state x reason -> lock level and wording', () => {
  it.each(STATUS_MATRIX)('$state / $reason', ({ state, reason, lock, blocked }) => {
    const s = status(state, reason);
    expect(lockLevelForStatus(s)).toBe(lock);
    if (state !== 'EXPIRED') return;
    const texts = [
      stateLabel('EXPIRED', reason),
      stateExplanation('EXPIRED', reason),
      bannerFor(s, NOW)?.text ?? '',
    ];
    for (const t of texts) {
      if (blocked) {
        expect(t).toMatch(/blokirana/);
        expect(t).not.toMatch(/istekla|suspendovana/);
      } else {
        expect(t).toMatch(/istekla/);
        expect(t).not.toMatch(/blokirana/);
      }
      // Never promise a view or a till action the server may refuse.
      expect(t).not.toMatch(/pregled radi|naplat|kasa|kasi/i);
    }
    // An expired date is not "važi do".
    expect(periodEndLabel('EXPIRED')).not.toMatch(/važi/);
  });
});

describe('402 body: code -> lock level and Serbian text', () => {
  const CODES: [unknown, LockLevel, RegExp][] = [
    ['subscription_expired', 'writes', /^Licenca je istekla\./],
    ['licence_blocked', 'full', /^Licenca je blokirana\./],
    ['no_entitlement', 'full', /^Licenca je blokirana\./],
    ['some_future_code', 'full', /^Licenca je blokirana\./],
    [undefined, 'full', /^Licenca je blokirana\./],
  ];
  it.each(CODES)('%s', (code, lock, text) => {
    expect(lockLevelForCode(code)).toBe(lock);
    const msg = licenceErrorMessage(402, code) ?? '';
    expect(msg).toMatch(text);
    // subscription_expired is never sent for a suspension, so the text must not claim it.
    expect(msg).not.toMatch(/suspendovana/);
    if (lock === 'full') expect(msg).toBe(BLOCKED_TEXT);
  });
  it('non-402 is left to the server text', () => {
    expect(licenceErrorMessage(500, 'subscription_expired')).toBeUndefined();
  });
});
