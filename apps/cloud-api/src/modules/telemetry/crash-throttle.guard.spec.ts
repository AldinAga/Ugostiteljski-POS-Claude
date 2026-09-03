import { ExecutionContext } from '@nestjs/common';
import {
  CRASH_THROTTLE_LONG_LIMIT,
  CRASH_THROTTLE_SHORT_LIMIT,
  CrashThrottleGuard,
} from './crash-throttle.guard';

function fakeContext(ip: string, res: any): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ ip }),
      getResponse: () => res,
    }),
  } as unknown as ExecutionContext;
}

function fakeResponse() {
  return { setHeader: jest.fn() };
}

describe('CrashThrottleGuard', () => {
  it('allows requests under both limits', () => {
    const guard = new CrashThrottleGuard();
    const res = fakeResponse();
    for (let i = 0; i < 50; i++) {
      expect(guard.canActivate(fakeContext('1.2.3.4', res))).toBe(true);
    }
  });

  it('trips the short window at 121 requests within 60s and sets Retry-After', () => {
    const guard = new CrashThrottleGuard();
    const res = fakeResponse();
    for (let i = 0; i < CRASH_THROTTLE_SHORT_LIMIT; i++) {
      guard.canActivate(fakeContext('9.9.9.9', res));
    }
    expect(() => guard.canActivate(fakeContext('9.9.9.9', res))).toThrow();
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
  });

  it('does not confuse two different client IPs', () => {
    const guard = new CrashThrottleGuard();
    const res = fakeResponse();
    for (let i = 0; i < CRASH_THROTTLE_SHORT_LIMIT; i++) {
      guard.canActivate(fakeContext('1.1.1.1', res));
    }
    // 1.1.1.1 is now at the limit, but a different IP is untouched.
    expect(guard.canActivate(fakeContext('2.2.2.2', res))).toBe(true);
  });

  it('resets the short window after it expires', () => {
    jest.useFakeTimers();
    try {
      const guard = new CrashThrottleGuard();
      const res = fakeResponse();
      for (let i = 0; i < CRASH_THROTTLE_SHORT_LIMIT; i++) {
        guard.canActivate(fakeContext('5.5.5.5', res));
      }
      expect(() => guard.canActivate(fakeContext('5.5.5.5', res))).toThrow();

      jest.advanceTimersByTime(61_000);
      expect(guard.canActivate(fakeContext('5.5.5.5', res))).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('trips the long window before accumulating a full day of 100/60s-equivalent traffic', () => {
    const guard = new CrashThrottleGuard();
    const res = fakeResponse();
    // Feed exactly the long-window limit without ever tripping the short
    // window (advance the short window's own clock between bursts) —
    // simplest is to just call `hit` at the long-limit count directly via
    // repeated short bursts across many distinct short windows using fake
    // timers, but for a unit test it's simpler and sufficient to confirm the
    // long window's OWN counter trips independently once its own limit is
    // reached, using fake timers to step past each short window.
    jest.useFakeTimers();
    try {
      let calls = 0;
      while (calls < CRASH_THROTTLE_LONG_LIMIT) {
        const remaining = CRASH_THROTTLE_LONG_LIMIT - calls;
        const batch = Math.min(CRASH_THROTTLE_SHORT_LIMIT, remaining);
        for (let i = 0; i < batch; i++) {
          guard.canActivate(fakeContext('7.7.7.7', res));
          calls++;
        }
        if (calls < CRASH_THROTTLE_LONG_LIMIT) jest.advanceTimersByTime(61_000); // reset short window only
      }
      expect(() => guard.canActivate(fakeContext('7.7.7.7', res))).toThrow();
    } finally {
      jest.useRealTimers();
    }
  });
});
