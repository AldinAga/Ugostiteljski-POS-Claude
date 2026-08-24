/**
 * Brute-force protection for the ONE unauthenticated write route the Gateway must keep open:
 * `POST /api/pairing/verify` (pairing-code redemption). A not-yet-paired terminal holds no
 * device credential by definition, so the code itself is the only control -- and the code is 6
 * digits (~1e6) with a 5-minute TTL. Unthrottled, a laptop on the same LAN exhausts that space
 * in well under the TTL. So the code is NOT sufficient protection on its own; this limiter is
 * the other half of the control.
 *
 * Only FAILED redemptions are counted -- a successful pairing consumes its code and is not
 * penalised, so a busy install day never trips the limit.
 *
 * Two windows, deliberately:
 *   - per client IP: the normal case; stops a single attacker.
 *   - global:        stops the same attack spread across spoofed/rotating source addresses on
 *                    a LAN where an attacker controls more than one address.
 *
 * ACCEPTED TRADEOFF: the global window means an attacker can deny *pairing* (only pairing --
 * every other route is unaffected) for the window duration. Pairing is a rare, operator-driven
 * action and the operator is physically at the site; a few minutes of delayed pairing is
 * strictly preferable to a redeemable code space that can be enumerated.
 *
 * In-memory on purpose: the window is minutes, the process is a single local service, and
 * persisting failure counters to SQLite would hand an attacker a cheap write amplification.
 * A gateway restart resets the counters -- an attacker who can restart the gateway service
 * already has host access and does not need to guess pairing codes.
 */

export interface PairingAttemptLimiterOptions {
  /** Failed attempts allowed per client address per window. */
  maxPerClient?: number;
  /** Failed attempts allowed across all clients per window. */
  maxGlobal?: number;
  windowMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

const DEFAULT_MAX_PER_CLIENT = 10;
const DEFAULT_MAX_GLOBAL = 30;
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;

export class PairingAttemptLimiter {
  private readonly maxPerClient: number;
  private readonly maxGlobal: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly failuresByClient = new Map<string, number[]>();
  private globalFailures: number[] = [];

  constructor(options: PairingAttemptLimiterOptions = {}) {
    this.maxPerClient = options.maxPerClient ?? DEFAULT_MAX_PER_CLIENT;
    this.maxGlobal = options.maxGlobal ?? DEFAULT_MAX_GLOBAL;
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** True when this client must be refused with 429 before the code is even looked up. */
  isBlocked(clientKey: string): boolean {
    const cutoff = this.now() - this.windowMs;
    this.globalFailures = this.globalFailures.filter((t) => t > cutoff);
    if (this.globalFailures.length >= this.maxGlobal) return true;

    const forClient = (this.failuresByClient.get(clientKey) ?? []).filter((t) => t > cutoff);
    if (forClient.length === 0) this.failuresByClient.delete(clientKey);
    else this.failuresByClient.set(clientKey, forClient);

    return forClient.length >= this.maxPerClient;
  }

  recordFailure(clientKey: string): void {
    const at = this.now();
    this.globalFailures.push(at);
    const forClient = this.failuresByClient.get(clientKey) ?? [];
    forClient.push(at);
    this.failuresByClient.set(clientKey, forClient);
  }

  /** Seconds a blocked client should wait, for the Retry-After header. */
  retryAfterSeconds(): number {
    return Math.ceil(this.windowMs / 1000);
  }
}
