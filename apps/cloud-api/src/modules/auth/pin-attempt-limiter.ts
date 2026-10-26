import type { GatewayTerminalPrincipal } from '../../common/auth/gateway-terminal.guard';

/** Wrong PINs one terminal may try inside the sliding window before it is locked. */
export const PIN_FAILURE_LIMIT = 10;
/** The sliding window the failures are counted in. */
export const PIN_FAILURE_WINDOW_MS = 15 * 60_000;
/** First lock; every further lock without a successful login in between doubles it. */
export const PIN_LOCK_BASE_MS = 60_000;
export const PIN_LOCK_MAX_MS = 15 * 60_000;

/**
 * "Limit za nove uređaje" (owner decision): terminals whose cloud row is younger than this share
 * ONE failure budget per gateway, on top of their own. Without it, anyone who can get codes made
 * (or a stolen gateway credential minting terminals) multiplies the per-terminal limit by the
 * number of fresh terminals. Older terminals are untouched by it.
 */
export const NEW_TERMINAL_AGE_MS = 24 * 3600_000;
/** Failures the new terminals of one gateway may make together inside PIN_FAILURE_WINDOW_MS. */
export const NEW_TERMINAL_FAILURE_LIMIT = 20;

/** The shared budget's key: per gateway, from the authenticated principal only. */
export function newTerminalBudgetKey(gatewayId: string): string {
  return `gw-new:${gatewayId}`;
}

export type PinClaim =
  { allowed: true; succeeded: () => void } | { allowed: false; retryAfterMs: number };

interface Attempt {
  at: number;
}

interface TerminalState {
  /** Attempts inside the window that were not confirmed correct: the failures. */
  failures: Attempt[];
  /** How many locks in a row: the lock length is BASE * 2^(locks-1), capped. */
  locks: number;
  lockedUntil: number;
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
 * Limits PIN guessing per terminal: PIN_FAILURE_LIMIT failures inside a sliding 15 minute window
 * lock the terminal for 60 s, each further lock doubles, up to 15 min. While locked the caller
 * must not look the PIN up at all, so a locked terminal is no oracle.
 *
 * A correct PIN does NOT clear the failures. Anyone on the floor knows their own PIN, so if a
 * success wiped the count, a guesser could make nine guesses, log in with their own PIN, and
 * start over: unlimited guessing. A success only hands back its own attempt and resets the
 * escalating lock length (so a restaurant that locked itself once is not punished twice as
 * hard later). Because the window is a window, not a streak, ten failures spread across a shift
 * with successes in between still lock the terminal; that is the point.
 *
 * The attempt is COUNTED when it is claimed, before the lookup, and a success hands it back with
 * `succeeded()`. Counting after the answer would be a check-then-write race: fifty requests in
 * flight together would all pass the check before any of them recorded a failure. Here the claim
 * itself is the guard (synchronous, so no two claims interleave), and a failure is simply "not
 * handed back". The claim that reaches the limit is itself still answered (its success undoes the
 * lock it set); the NEXT claim meets the lock. After a lock ends the window still holds those
 * failures, so exactly one attempt is allowed and the next lock is twice as long.
 *
 * Storage is in this process's memory, the same documented limitation as the global throttler and
 * CrashThrottleGuard: with N replicas the limits are N times higher, and a restart resets every
 * counter. The clock is injected so tests do not sleep.
 */
export class PinAttemptLimiter {
  private readonly terminals = new Map<string, TerminalState>();
  /** Failures inside the window per shared budget (`gw-new:<gatewayId>`). */
  private readonly shared = new Map<string, Attempt[]>();

  constructor(private readonly clock: () => number = Date.now) {}

  /** Whether a terminal created at `createdAt` counts as new, on this limiter's clock. */
  isNewTerminal(createdAt: Date | null | undefined): boolean {
    if (!createdAt) return false;
    return this.clock() - createdAt.getTime() < NEW_TERMINAL_AGE_MS;
  }

  /**
   * `sharedKey` is given for a NEW terminal only: the attempt then also needs room in that
   * gateway's shared budget, and counts there too. The shared budget is a plain sliding window
   * with the per-terminal semantics: a success hands back only its own attempt, and a refusal
   * (by either budget) spends nothing in either. While it is full, the attempt is refused until
   * its oldest failure leaves the window.
   */
  claim(key: string, sharedKey?: string): PinClaim {
    const now = this.clock();
    let state = this.terminals.get(key);
    if (state) this.expire(state, now);
    if (state && state.lockedUntil > now) {
      // A refused attempt changes nothing, so hammering a locked terminal cannot extend its lock.
      return { allowed: false, retryAfterMs: state.lockedUntil - now };
    }
    let sharedFailures: Attempt[] | undefined;
    if (sharedKey) {
      sharedFailures = (this.shared.get(sharedKey) ?? []).filter(
        (a) => now - a.at <= PIN_FAILURE_WINDOW_MS
      );
      this.shared.set(sharedKey, sharedFailures);
      if (sharedFailures.length >= NEW_TERMINAL_FAILURE_LIMIT) {
        return {
          allowed: false,
          retryAfterMs: sharedFailures[0]!.at + PIN_FAILURE_WINDOW_MS - now,
        };
      }
    }
    if (state && this.isIdle(state, now)) {
      this.terminals.delete(key);
      state = undefined;
    }
    if (!state) {
      this.prune(now);
      state = { failures: [], locks: 0, lockedUntil: 0 };
      this.terminals.set(key, state);
    }
    const attempt: Attempt = { at: now };
    state.failures.push(attempt);
    sharedFailures?.push(attempt);
    let lockSetHere = 0;
    if (state.failures.length >= PIN_FAILURE_LIMIT) {
      state.locks += 1;
      lockSetHere = now + Math.min(PIN_LOCK_BASE_MS * 2 ** (state.locks - 1), PIN_LOCK_MAX_MS);
      state.lockedUntil = lockSetHere;
    }
    const owner = state;
    return {
      allowed: true,
      succeeded: () => {
        // Only this attempt is handed back; the other failures stay in the window.
        const i = owner.failures.indexOf(attempt);
        if (i >= 0) owner.failures.splice(i, 1);
        // The live list, never the one captured at claim time: another new terminal's claim
        // during the PIN lookup replaces it with a freshly filtered copy.
        const live = sharedKey ? this.shared.get(sharedKey) : undefined;
        const j = live?.indexOf(attempt) ?? -1;
        if (j >= 0) live!.splice(j, 1);
        // Forgive the lock level, and undo the lock this claim set, ONLY when fewer than ten failures
        // remain in the window (nine typos and then the right PIN is an honest login). With the window still nearly full, a success is exactly what a guesser
        // with a valid PIN of their own can produce after every lock; resetting then would give
        // them one guess per minute forever, with no doubling.
        if (owner.failures.length < PIN_FAILURE_LIMIT) {
          owner.locks = 0;
          if (lockSetHere && owner.lockedUntil === lockSetHere) owner.lockedUntil = 0;
        }
      },
    };
  }

  private expire(state: TerminalState, now: number): void {
    state.failures = state.failures.filter((a) => now - a.at <= PIN_FAILURE_WINDOW_MS);
  }

  /** Nothing left to remember: no failure in the window and no lock running. */
  private isIdle(state: TerminalState, now: number): boolean {
    return state.failures.length === 0 && state.lockedUntil <= now;
  }

  private prune(now: number): void {
    if (this.shared.size >= 1000) {
      for (const [key, list] of this.shared) {
        if (list.every((a) => now - a.at > PIN_FAILURE_WINDOW_MS)) this.shared.delete(key);
      }
    }
    if (this.terminals.size < 1000) return;
    for (const [key, s] of this.terminals) {
      this.expire(s, now);
      if (this.isIdle(s, now)) this.terminals.delete(key);
    }
  }
}
