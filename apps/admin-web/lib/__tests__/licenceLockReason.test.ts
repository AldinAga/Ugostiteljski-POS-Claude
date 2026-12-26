import { afterEach, describe, expect, it } from 'vitest';
import {
  assertWritable,
  escalateLicenceLock,
  getLicenceLockInfo,
  lockInfoForStatus,
  lockLevelForCode,
  lockLevelForStatus,
  setLicenceLockLevel,
} from '../licenceLock';
import { acceptSession, clearSessionMemory, markSessionUnauthenticated } from '@/utils/sessionAuth';
import { BLOCKED_TEXT, NO_LICENCE_TEXT } from '../licence';

// A write refused before the network must read like the server's 402 for the same reason.
const SUSPENDED = 'Licenca je suspendovana. Rad je blokiran. Obratite se podršci.';
const REVOKED = 'Licenca je opozvana. Rad je blokiran. Obratite se podršci.';
const CANCELLED = 'Pretplata je otkazana. Za ponovno aktiviranje se obratite podršci.';
const EXPIRED = /^Licenca je istekla\./;

const lockFromStatus = (s: { state: string; reason?: string }) =>
  setLicenceLockLevel(lockLevelForStatus(s), lockInfoForStatus(s));
const refusal = () => {
  try {
    assertWritable('/settings');
  } catch (e) {
    return e as Error & { code?: string; reason?: string; status?: number };
  }
  throw new Error('write was not refused');
};

afterEach(() => setLicenceLockLevel('none'));

describe('pre-flight refusal knows the reason', () => {
  it.each([
    [{ state: 'EXPIRED', reason: 'suspended' }, SUSPENDED],
    [{ state: 'EXPIRED', reason: 'revoked' }, REVOKED],
    [{ state: 'EXPIRED', reason: 'cancelled' }, CANCELLED],
    [{ state: 'EXPIRED', reason: 'unknown' }, BLOCKED_TEXT],
    [{ state: 'EXPIRED', reason: 'expired' }, EXPIRED],
    [{ state: 'NONE' }, NO_LICENCE_TEXT],
  ])('from a fetched status %j', (status, text) => {
    lockFromStatus(status);
    const err = refusal();
    expect(err.status).toBe(402);
    if (typeof text === 'string') expect(err.message).toBe(text);
    else expect(err.message).toMatch(text);
  });

  it.each([
    ['licence_blocked', 'suspended', SUSPENDED],
    ['licence_blocked', 'revoked', REVOKED],
    ['licence_blocked', 'cancelled', CANCELLED],
    ['no_entitlement', undefined, NO_LICENCE_TEXT],
  ])('from a 402 body %s / %s', (code, reason, text) => {
    escalateLicenceLock(lockLevelForCode(code), { code, reason });
    expect(refusal().message).toBe(text);
  });

  it('a later 402 with a reason fills in a lock first learned without one', () => {
    escalateLicenceLock('full', { code: 'licence_blocked' });
    expect(refusal().message).toBe(BLOCKED_TEXT);
    escalateLicenceLock('full', { code: 'licence_blocked', reason: 'cancelled' });
    expect(refusal().message).toBe(CANCELLED);
  });

  it('keeps the old generic text when nothing about the reason is known', () => {
    setLicenceLockLevel('full');
    expect(refusal().message).toBe(BLOCKED_TEXT);
    setLicenceLockLevel('writes');
    expect(refusal().message).toMatch(EXPIRED);
  });
});

describe('the reason is reset wherever the lock is', () => {
  const lockCancelled = () => lockFromStatus({ state: 'EXPIRED', reason: 'cancelled' });

  it.each([
    ['clearSessionMemory (logout)', () => clearSessionMemory()],
    ['markSessionUnauthenticated', () => markSessionUnauthenticated()],
    ['acceptSession (new session)', () => acceptSession(undefined)],
    ['a fetched VALID', () => lockFromStatus({ state: 'VALID' })],
    ['a fetched GRACE', () => lockFromStatus({ state: 'GRACE' })],
  ])('%s', (_name, reset) => {
    lockCancelled();
    expect(getLicenceLockInfo().reason).toBe('cancelled');
    reset();
    expect(getLicenceLockInfo()).toEqual({});
    expect(() => assertWritable('/settings')).not.toThrow();
    // A later generic lock must not inherit the old reason.
    setLicenceLockLevel('full');
    expect(refusal().message).toBe(BLOCKED_TEXT);
  });
});
