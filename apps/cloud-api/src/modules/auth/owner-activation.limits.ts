import type { OwnerInviteInfo } from '../parent-link/parent-link.client';

/** How long an invite lookup answer is reused, whatever it said. */
export const INVITE_CACHE_TTL_MS = 60_000;

/**
 * Hosted calls (invite lookups and claims) this process may make for owner activation per
 * minute, across ALL callers. The per-IP throttle (5/min) bounds one client, not many; the
 * parent's service-token bucket is shared with the licence feed and the hourly sweep, so a
 * public endpoint must never be able to drain it. 120 is a fifth of the parent's 600/min.
 * It is per process: with N API replicas the ceiling is N times this, still bounded.
 */
export const ACTIVATION_PARENT_CALLS_PER_MINUTE = 120;

export interface ActivationLimitOptions {
  cacheTtlMs?: number;
  callsPerMinute?: number;
  /** Test seam. */
  now?: () => number;
}

interface CacheEntry {
  at: number;
  /** null = the parent has no invite for this subscription (404). */
  invite: OwnerInviteInfo | null;
}

/**
 * Short memory of what the parent said about each subscription's invite, so repeated
 * activation attempts (typos, retries, a hostile caller rotating IPs) cost the parent one
 * lookup per subscription per minute instead of one per request.
 *
 * Stale entries are kept (bounded) rather than deleted: how long ago a subscription was last
 * asked about is what lets the scan rotate through a long backlog instead of re-asking the
 * newest restaurants every time. Only answers are stored; a failed lookup is never cached, so
 * an outage cannot turn into "no invite".
 */
export class InviteLookupCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number,
    private readonly maxEntries = 5_000
  ) {}

  get(subscriptionId: string): (CacheEntry & { fresh: boolean }) | undefined {
    const e = this.entries.get(subscriptionId);
    return e ? { ...e, fresh: this.now() - e.at < this.ttlMs } : undefined;
  }

  set(subscriptionId: string, invite: OwnerInviteInfo | null): void {
    this.entries.delete(subscriptionId); // re-insert so Map order is oldest-first
    this.entries.set(subscriptionId, { at: this.now(), invite });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  /** After a claim the parent's state changed (used, locked, attempts), so forget the answer. */
  forget(subscriptionId: string): void {
    this.entries.delete(subscriptionId);
  }
}

/** Fixed one-minute window; simple on purpose, the limit is a safety ceiling not a quota. */
export class CallBudget {
  private windowStart = 0;
  private used = 0;

  constructor(
    private readonly limit: number,
    private readonly now: () => number
  ) {}

  /** Takes one call from the budget; false means exhausted and the call must not be made. */
  tryTake(): boolean {
    const t = this.now();
    if (t - this.windowStart >= 60_000) {
      this.windowStart = t;
      this.used = 0;
    }
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }

  /** Counts a call that must go ahead regardless (a claim for a matched invite). */
  take(): void {
    this.tryTake();
  }
}
