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

  /** A correct PIN: the attempt is claimed, then handed back. */
  function succeed(key: string) {
    const c = limiter.claim(key);
    expect(c.allowed).toBe(true);
    if (c.allowed) c.succeeded();
  }

  it('a success does not clear earlier failures: 9 wrong, 1 right, 1 wrong locks', () => {
    failTimes(T1, 9);
    succeed(T1); // the tenth attempt in the window; nine failures remain
    failTimes(T1, 1); // the tenth failure
    expect(limiter.claim(T1).allowed).toBe(false);
  });

  it('nine typos and then the right PIN leave no lock behind, and a second right PIN gets in', () => {
    failTimes(T1, 9);
    succeed(T1);
    succeed(T1);
    succeed(T1);
    expect(limiter.claim(T1).allowed).toBe(true);
  });

  it('a success hands back only its own attempt', () => {
    failTimes(T1, 8);
    for (let i = 0; i < 5; i++) succeed(T1);
    failTimes(T1, 1); // the ninth failure: still allowed, still not locked
    expect(limiter.claim(T1).allowed).toBe(true); // the tenth failure
    expect(limiter.claim(T1).allowed).toBe(false);
  });

  it('counts failures in a sliding window, not a streak', () => {
    failTimes(T1, 9);
    now += 10 * 60_000;
    failTimes(T1, 1);
    expect(limiter.claim(T1).allowed).toBe(false);
  });

  it('lets failures age out of the window', () => {
    failTimes(T1, 9);
    now += 15 * 60_000 + 1;
    failTimes(T1, 1);
    expect(limiter.claim(T1).allowed).toBe(true);
  });

  it('after a lock ends exactly one attempt is allowed and the next lock is twice as long', () => {
    expect(PIN_LOCK_MAX_MS).toBe(900_000);
    failTimes(T1, 10);
    const expected = [60_000, 120_000, 240_000, 480_000, 900_000];
    for (let i = 0; i < expected.length; i++) {
      const refused = limiter.claim(T1);
      expect(refused.allowed === false && refused.retryAfterMs).toBe(expected[i]);
      now += expected[i] - 1;
      expect(limiter.claim(T1).allowed).toBe(false);
      now += 1;
      // The lock has ended: one more guess is let through, and it re-locks for twice as long.
      expect(limiter.claim(T1).allowed).toBe(true);
    }
  });

  it('own correct PIN after a lock does not reset the doubling: the next lock is 120 s', () => {
    failTimes(T1, 10);
    now += PIN_LOCK_BASE_MS;
    succeed(T1); // the one attempt after the lock is correct, but the window is still full
    const refused = limiter.claim(T1); // the next (wrong) guess meets the doubled lock
    expect(refused.allowed === false && refused.retryAfterMs).toBe(2 * PIN_LOCK_BASE_MS);
  });

  it('a success does forgive the lock level once few failures remain in the window', () => {
    failTimes(T1, 5);
    now += 14 * 60_000;
    failTimes(T1, 5); // locks (level 1)
    now += 14 * 60_000; // the first five have aged out, the lock is long over
    succeed(T1);
    failTimes(T1, 5); // back to ten in the window: level 1 again, not level 2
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
