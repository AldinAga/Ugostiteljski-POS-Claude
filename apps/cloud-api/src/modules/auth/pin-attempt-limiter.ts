import type { GatewayTerminalPrincipal } from '../../common/auth/gateway-terminal.guard';

/** Wrong PINs one terminal may try in a row before it is locked. */
export const PIN_FAILURE_LIMIT = 10;
/** First lock; every further lock without a successful login in between doubles it. */
export const PIN_LOCK_BASE_MS = 60_000;
export const PIN_LOCK_MAX_MS = 15 * 60_000;
/** A terminal quiet for this long (after any lock ended) starts from scratch. */
const PIN_FORGET_AFTER_MS = 15 * 60_000;

export type PinClaim = { allowed: true } | { allowed: false; retryAfterMs: number };

interface TerminalState {
  /** Attempts since the last lock or success; 0..PIN_FAILURE_LIMIT-1 between claims. */
  attempts: number;
  /** How many locks in a row: the lock length is BASE * 2^(locks-1), capped. */
  locks: number;
  lockedUntil: number;
  lastTouch: number;
}

/**
 * The key for one terminal: the same `gw:<gatewayId>:t:<terminalId>` GatewayTerminalGuard uses for
 * its own failures. It is built from the authenticated principal only, never from a header or the
 * body, and it deliberately has NO tenant part: the lock is per terminal, so one terminal's
 * failures can never lock another (a restaurant-wide lock would let one stale till or one guesser
 * stop every till of the restaurant; the owner chose per terminal only).
 */
export function pinLimiterKey(
  principal: Pick<GatewayTerminalPrincipal, 'gatewayId' | 'terminalId'>
): string {
  return `gw:${principal.gatewayId}:t:${principal.terminalId.toLowerCase()}`;
}

/**
 * Limits PIN guessing per terminal: after PIN_FAILURE_LIMIT wrong PINs in a row the terminal is
 * locked for 60 s, each further lock doubles, up to 15 min, and a success resets everything. While
 * locked the caller must not look the PIN up at all, so a locked terminal is no oracle.
 *
 * The attempt is COUNTED when it is claimed, before the lookup, and a success hands it back with
 * release(). Counting after the answer would be a check-then-write race: fifty requests in flight
 * together would all pass the check before any of them recorded a failure. Here the claim itself is
 * the guard (synchronous, so no two claims interleave), and a failure is simply "not released".
 *
 * Storage is in this process's memory, the same documented limitation as the global throttler and
 * CrashThrottleGuard: with N replicas the limits are N times higher, and a restart resets every
 * counter. The clock is injected so tests do not sleep.
 */
export class PinAttemptLimiter {
  private readonly terminals = new Map<string, TerminalState>();

  constructor(private readonly clock: () => number = Date.now) {}

  claim(key: string): PinClaim {
    const now = this.clock();
    let state = this.terminals.get(key);
    if (state && now - Math.max(state.lastTouch, state.lockedUntil) > PIN_FORGET_AFTER_MS) {
      this.terminals.delete(key);
      state = undefined;
    }
    if (state && state.lockedUntil > now) {
      // A refused attempt changes nothing, so hammering a locked terminal cannot extend its lock.
      return { allowed: false, retryAfterMs: state.lockedUntil - now };
    }
    if (!state) {
      this.prune(now);
      state = { attempts: 0, locks: 0, lockedUntil: 0, lastTouch: now };
      this.terminals.set(key, state);
    }
    state.lastTouch = now;
    state.attempts += 1;
    if (state.attempts >= PIN_FAILURE_LIMIT) {
      // This attempt still gets its answer; the NEXT one meets the lock. A success releases it.
      state.locks += 1;
      state.attempts = 0;
      state.lockedUntil =
        now + Math.min(PIN_LOCK_BASE_MS * 2 ** (state.locks - 1), PIN_LOCK_MAX_MS);
    }
    return { allowed: true };
  }

  /** A correct PIN: forget the terminal's failures and its lock history. */
  release(key: string): void {
    this.terminals.delete(key);
  }

  private prune(now: number): void {
    if (this.terminals.size < 1000) return;
    for (const [key, s] of this.terminals) {
      if (now - Math.max(s.lastTouch, s.lockedUntil) > PIN_FORGET_AFTER_MS)
        this.terminals.delete(key);
    }
  }
}
