import {
  PIN_FAILURE_LIMIT,
  PIN_LOCK_BASE_MS,
  PIN_LOCK_MAX_MS,
  PinAttemptLimiter,
  pinLimiterKey,
} from './pin-attempt-limiter';

describe('PinAttemptLimiter', () => {
  let now: number;
  let limiter: PinAttemptLimiter;
  const T1 = 'gw:g1:t:term-1';
  const T2 = 'gw:g1:t:term-2';

  beforeEach(() => {
    now = 1_000_000;
    limiter = new PinAttemptLimiter(() => now);
  });

  /** Every attempt is claimed and then fails (a failure is simply "no release"). */
  function failTimes(key: string, n: number) {
    for (let i = 0; i < n; i++) expect(limiter.claim(key).allowed).toBe(true);
  }

  it('lets exactly ten wrong PINs through and refuses the eleventh', () => {
    expect(PIN_FAILURE_LIMIT).toBe(10);
    failTimes(T1, 10);
    const eleventh = limiter.claim(T1);
    expect(eleventh.allowed).toBe(false);
    expect(eleventh.allowed === false && eleventh.retryAfterMs).toBe(PIN_LOCK_BASE_MS);
  });

  it('does not lock a sibling terminal (the lock is per terminal only)', () => {
    failTimes(T1, 10);
    expect(limiter.claim(T1).allowed).toBe(false);
    expect(limiter.claim(T2).allowed).toBe(true);
  });

  it('has no tenant-wide lock: failures of many terminals never lock another one', () => {
    for (let i = 0; i < 20; i++) failTimes(`gw:g1:t:term-${i}`, 9);
    expect(limiter.claim('gw:g1:t:fresh').allowed).toBe(true);
  });

  it('a success resets the failure count', () => {
    failTimes(T1, 9);
    limiter.release(T1);
    failTimes(T1, 10);
    expect(limiter.claim(T1).allowed).toBe(false);
  });

  it('unlocks after the lock ends and doubles the next lock up to the cap', () => {
    const expected = [60_000, 120_000, 240_000, 480_000, 900_000, 900_000];
    expect(PIN_LOCK_MAX_MS).toBe(900_000);
    for (const ms of expected) {
      failTimes(T1, 10);
      const refused = limiter.claim(T1);
      expect(refused.allowed === false && refused.retryAfterMs).toBe(ms);
      now += ms - 1;
      expect(limiter.claim(T1).allowed).toBe(false);
      now += 1;
    }
  });

  it('a success clears the doubling too', () => {
    failTimes(T1, 10);
    now += PIN_LOCK_BASE_MS;
    limiter.release(T1);
    failTimes(T1, 10);
    const refused = limiter.claim(T1);
    expect(refused.allowed === false && refused.retryAfterMs).toBe(PIN_LOCK_BASE_MS);
  });

  it('a refused attempt does not extend the lock', () => {
    failTimes(T1, 10);
    now += 30_000;
    for (let i = 0; i < 50; i++) limiter.claim(T1);
    const refused = limiter.claim(T1);
    expect(refused.allowed === false && refused.retryAfterMs).toBe(30_000);
  });

  it('counts the attempt BEFORE the lookup, so concurrent guesses cannot all slip through', () => {
    // Fifty requests claim before any of them has an answer: only ten may proceed.
    const results = Array.from({ length: 50 }, () => limiter.claim(T1).allowed);
    expect(results.filter(Boolean)).toHaveLength(10);
  });

  it('forgets a terminal that has been quiet, so state does not grow without bound', () => {
    failTimes(T1, 3);
    now += 16 * 60_000;
    failTimes(T1, 9);
    expect(limiter.claim(T1).allowed).toBe(true);
  });

  it('builds the key from gateway and terminal, never from tenant', () => {
    expect(pinLimiterKey({ gatewayId: 'g1', terminalId: 'T-ABC' } as any)).toBe('gw:g1:t:t-abc');
  });
});
